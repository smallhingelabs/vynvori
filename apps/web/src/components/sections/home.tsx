import Image from "next/image";
import Link from "next/link";
import { Fragment } from "react";
import type { Catalogue, HeroSection, HouseGridSection, Look, Section, SpecTableSection, StorySection, StudioBandSection } from "@/brands";
import { HeroSlot } from "@/components/home/hero-slot";
import { CheckedStamp } from "@/components/home/stamp";
import { BrandSymbol } from "@/components/home/symbol";
import { HOUSE_ART, Tee } from "@/components/home/tee";
import { HERO_PREVIEW_NOTE, STUDIO_BAND_STATE } from "@/lib/spec-copy";
import { MakeBand, PartsProcedure, PartsPromise, PasswordHero, PatchNotes, Shelves } from "./password";
import { ART_BY_KEY, BrokenLines, Crops, Slot } from "./shared";

// The designed blocks a brand's home page can list, in the order it lists them. Each block owns its markup and layout;
// content supplies only the words and links named in its schema (src/brands/schema.ts). "how-it-works" and "promise"
// carry the proof, human-check and returns promises and take no content at all.

function Hero({ section }: { section: HeroSection }) {
  return <section className="hs" aria-labelledby="hs-h">
    <div className="hs-copy">
      <p className="meta hs-eyebrow">{section.eyebrow.map((item, index) => <Fragment key={item}>{index > 0 ? <i aria-hidden="true" /> : null}{item}</Fragment>)}</p>
      <h1 className="display d1" id="hs-h"><BrokenLines lines={section.headline} /></h1>
      <p className="lede">{section.lede}</p>
      <div className="cta-row hs-ctas"><Link className="button button-primary btn-lg" href={section.primary.href}>{section.primary.label}</Link><Link className="text-link" href={section.secondary.href}>{section.secondary.label}</Link></div>
      <p className="meta muted">{HERO_PREVIEW_NOTE}</p>
    </div>
    <HeroSlot />
  </section>;
}

function HowItWorks() {
  const [rupture, orbit] = HOUSE_ART;
  return <section className="sec how" aria-labelledby="how-h">
    <header className="sec-h"><p className="meta">How it works</p><h2 className="display d2" id="how-h">Three steps. One of them is ours.</h2></header>
    <ol className="strip"><Crops />
      <li><span className="meta step-n">01</span><div className="strip-fig"><div className="mini-zone"><svg className="zone-line" aria-hidden="true"><rect x="0.5" y="0.5" width="100%" height="100%" /></svg><Image src={rupture.src} alt="" width={600} height={800} /></div></div><h3>Drop your art</h3><p>A PNG, JPEG or WebP. It snaps into the print zone and you move it until it sits right.</p></li>
      <li><span className="meta step-n">02</span><div className="strip-fig"><div className="mini-proof"><Image src={orbit.src} alt="" width={600} height={800} /><span className="proof-bar" aria-hidden="true"><i /><i /><i /><i /><i /><i /></span></div></div><h3>Approve the proof</h3><p>You see exactly what we print. Nothing is made until you say so.</p></li>
      <li><span className="meta step-n">03</span><div className="strip-fig"><CheckedStamp /></div><h3>A person checks it</h3><p>Someone in Dhaka compares the print with your proof before your shirt ships.</p></li>
    </ol>
  </section>;
}

function HouseGrid({ section }: { section: HouseGridSection }) {
  const featured = section.featured, art = ART_BY_KEY[featured.art];
  return <section className="sec house" aria-labelledby="house-h">
    <header className="sec-h sec-h-row"><div><p className="meta">{section.kicker} <span className="slot-tag">{section.sampleTag}</span></p><h2 className="display d2" id="house-h">{section.heading}</h2></div><Link className="text-link" href={section.seeMore.href}>{section.seeMore.label}</Link></header>
    <div className="house-grid">
      <figure className="house-lg"><Image src={featured.image.src} width={featured.image.width} height={featured.image.height} sizes="(max-width: 1020px) 100vw, 58vw" alt={featured.image.alt} /><figcaption className="cap"><b>{art.name}</b><span className="meta">{featured.detail}</span><span className="meta">{featured.note}</span></figcaption></figure>
      {section.items.map(item => { const piece = ART_BY_KEY[item.art]; return <figure key={item.art} className="house-sm"><div className="house-fig"><Tee art={piece} zone="none" /></div><figcaption className="cap"><b>{piece.name}</b><span className="meta">{item.detail}</span><Slot>price</Slot></figcaption></figure>; })}
    </div>
  </section>;
}

function SpecTable({ section }: { section: SpecTableSection }) {
  return <section className="sec blank" aria-labelledby="blank-h">
    <div className="blank-fig"><Tee side="back" zone="none" label={section.figureLabel} /><i className="dim dim-a" aria-hidden="true"><b>A</b></i><i className="dim dim-b" aria-hidden="true"><b>B</b></i></div>
    <div className="blank-copy"><p className="meta">{section.kicker}</p><h2 className="display d2" id="blank-h"><BrokenLines lines={section.heading} /></h2>
      <table className="spec"><caption className="sr-only">{section.caption}</caption><tbody>
        {section.rows.map(row => <tr key={row.label}><th scope="row">{row.label}</th><td>{"slot" in row.value ? <Slot>{row.value.slot}</Slot> : row.value.text}</td></tr>)}
      </tbody></table>
      <Link className="text-link" href={section.link.href}>{section.link.label}</Link></div>
  </section>;
}

function PromiseSection() {
  return <section className="sec promise" aria-labelledby="pr-h">
    <div><p className="meta">The promise</p><h2 className="display d2" id="pr-h">You approve it.<br />{" "}A person checks it.<br />{" "}Wrong? We reprint it.</h2></div>
    <div className="promise-side"><CheckedStamp className="promise-stamp" /><p>Custom pieces can&apos;t come back for a change of mind. If the mistake is ours, the reprint is too.</p><p><Slot>policy text</Slot></p></div>
  </section>;
}

function StudioBand({ section }: { section: StudioBandSection }) {
  return <section className="sec band studio-band" aria-labelledby="band-h">
    <div className="band-copy"><p className="meta">{section.kicker}</p><h2 className="display d2" id="band-h"><BrokenLines lines={section.heading} /></h2><p className="lede">{section.lede}</p>
      <div className="cta-row"><Link className="button button-outline btn-lg" href={section.cta.href}>{section.cta.label}</Link><span className="meta muted">{STUDIO_BAND_STATE} <Slot>package price</Slot></span></div></div>
    <div className="band-dirs" aria-hidden="true">{HOUSE_ART.map((art, i) => <div className="dir-sheet" key={art.name}><Crops /><Image src={art.src} alt="" width={600} height={800} /><p className="meta">Direction {i + 1}</p></div>)}</div>
  </section>;
}

function Story({ section }: { section: StorySection }) {
  return <section className="sec story" aria-labelledby="story-h">
    <div className="story-mark"><BrandSymbol accentDiamond /></div>
    <div><p className="meta">{section.kicker}</p><h2 className="display d3" id="story-h">{section.heading}</h2><p className="lede">{section.body}</p></div>
  </section>;
}

/**
 * Renders a page's ordered section list. The switch is exhaustive: adding a section type to the schema fails the type check here.
 * The two disclosure sections ("how-it-works" and "promise") are drawn in the brand's look; neither takes content in either look.
 */
export function Sections({ sections, look, catalogue }: { sections: readonly Section[]; look: Look; catalogue: Catalogue | null }) {
  const parts = look === "password-catalogue";
  return <>{sections.map(section => {
    switch (section.type) {
      case "hero": return <Hero key={section.type} section={section} />;
      case "password-hero": return <PasswordHero key={section.type} section={section} catalogue={catalogue} />;
      case "how-it-works": return parts ? <PartsProcedure key={section.type} /> : <HowItWorks key={section.type} />;
      case "house-grid": return <HouseGrid key={section.type} section={section} />;
      case "spec-table": return <SpecTable key={section.type} section={section} />;
      case "promise": return parts ? <PartsPromise key={section.type} /> : <PromiseSection key={section.type} />;
      case "studio-band": return <StudioBand key={section.type} section={section} />;
      case "story": return <Story key={section.type} section={section} />;
      case "make-band": return <MakeBand key={section.type} section={section} />;
      // defineBrand refuses these two sections on a brand without a catalogue, so null here is only for the type checker.
      case "patch-notes": return catalogue ? <PatchNotes key={section.type} section={section} catalogue={catalogue} /> : null;
      case "shelves": return catalogue ? <Shelves key={section.type} section={section} catalogue={catalogue} /> : null;
    }
  })}</>;
}
